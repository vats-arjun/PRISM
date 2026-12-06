// Permission Guard — Background Service Worker (ES Module)
// Coordinates Permission Guard (Layers 1–3, badges, Shadow DOM alerts, trusted sites)
// AND Terms & Conditions Analyzer (policy fetching, backend/local analysis, session cache).

import { analyzePolicy } from "./terms-analyzer/termsAnalyzer.js";
import { filterRelevantClauses } from "./terms-analyzer/clauseFilter.js";
import { extractTextFromHtml } from "./terms-analyzer/policyExtractor.js";
import { createSessionPolicyCache, getNormalizedOrigin } from "./terms-analyzer/sessionCache.js";

const MAX_EVENTS_PER_TAB = 50;
const CATEGORY_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const LLM_API_URL = "http://localhost:4000/api/classify";
const TERMS_API_URL = "http://localhost:4000/api/analyze-terms";
const LLM_TIMEOUT_MS = 12000;
const TRUSTED_DOMAINS_KEY = "trustedDomains";
const EXCESSIVE_THRESHOLD = 66;

const TRACKED_SITES_KEY = "trackedSites";
const HYGIENE_SETTINGS_KEY = "hygieneSettings";
const DEFAULT_HYGIENE_SETTINGS = { staleDays: 30, notificationsEnabled: true };
const HYGIENE_ALARM_NAME = "PERM_GUARD_HYGIENE_CHECK";
const HYGIENE_ALARM_PERIOD_MINUTES = 360;
const DAY_MS = 86400000;
const NOTIFY_COOLDOWN_MS = 7 * DAY_MS;

const BOT_GATE_REGEX = /\b(verify you are human|just a moment|enable javascript and cookies|checking your browser|attention required|access denied|cf-challenge|recaptcha|hcaptcha)\b/i;

// Local hostnames to skip for caching (testing environments)
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

// Common two-part public suffixes for multi-level subdomain normalization
const TWO_PART_SECOND_LEVELS = new Set(["co", "com", "org", "net", "gov", "edu", "ac"]);

// In-memory caches & concurrency guards (reset each service-worker wake cycle)
let matrixCache = null;
const tabStorageQueues = new Map();
const inFlightLlmRequests = new Map();
const termsSessionCache = createSessionPolicyCache(chrome.storage.session);
let hygieneStorageQueue = Promise.resolve();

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

function registrableDomain(hostname) {
  if (!hostname) return "";
  hostname = hostname.replace(/\.$/, "").toLowerCase();
  if (LOCAL_HOSTS.has(hostname)) return hostname;
  const parts = hostname.split(".");
  if (parts.length >= 3) {
    const tld = parts[parts.length - 1];
    const sld = parts[parts.length - 2];
    if (tld.length === 2 && TWO_PART_SECOND_LEVELS.has(sld)) {
      return parts.slice(-3).join(".");
    }
  }
  if (parts.length >= 2) return parts.slice(-2).join(".");
  return hostname;
}

function areDifferentOrigins(hostA, hostB) {
  const a = (hostA || "").trim().toLowerCase();
  const b = (hostB || "").trim().toLowerCase();
  if (!a || !b) return false;
  if (LOCAL_HOSTS.has(a) || LOCAL_HOSTS.has(b)) {
    return a !== b;
  }
  return registrableDomain(a) !== registrableDomain(b);
}

function enqueueTabStorage(tabId, fn) {
  const prev = tabStorageQueues.get(tabId) || Promise.resolve();
  const next = prev.then(fn, fn);
  tabStorageQueues.set(tabId, next);
  next.finally(() => {
    if (tabStorageQueues.get(tabId) === next) {
      tabStorageQueues.delete(tabId);
    }
  });
  return next;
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
  if (!hostname) return true;
  return LOCAL_HOSTS.has(hostname.toLowerCase());
}

function normalizeDomain(domain) {
  return String(domain || "").trim().toLowerCase();
}

async function getTrustedDomains() {
  try {
    const result = await chrome.storage.local.get(TRUSTED_DOMAINS_KEY);
    const list = result[TRUSTED_DOMAINS_KEY];
    return Array.isArray(list) ? list : [];
  } catch (_) {
    return [];
  }
}

async function addTrustedDomain(domain) {
  const normalized = normalizeDomain(domain);
  const current = await getTrustedDomains();
  if (normalized && !current.includes(normalized)) {
    current.push(normalized);
    await chrome.storage.local.set({ [TRUSTED_DOMAINS_KEY]: current });
  }
  return current;
}

async function removeTrustedDomain(domain) {
  const normalized = normalizeDomain(domain);
  const current = await getTrustedDomains();
  const updated = current.filter((d) => d !== normalized);
  await chrome.storage.local.set({ [TRUSTED_DOMAINS_KEY]: updated });
  return updated;
}

async function isDomainTrusted(hostname) {
  const normalized = normalizeDomain(hostname);
  if (!normalized) return false;
  const trusted = await getTrustedDomains();
  return trusted.includes(normalized);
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
               "marketplace", "deals", "offer", "try-on", "try on",
               "glasses", "fashion", "price"]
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
  thirdPartyLabel
}) {
  const isHighSensitivity = HIGH_SENSITIVITY_KEYS.has(permKey);
  const baseScore         = BASE_SCORES[verdict] ?? 25;
  const gesturePenalty    = (noUserGesture && permKey !== "permissions_query") ? 20 : 0;
  const originPenalty     = isThirdParty ? 30 : 0;
  const sensitivityBonus  = (isHighSensitivity && baseScore > 0) ? 15 : 0;
  const score             = Math.min(100, baseScore + gesturePenalty + originPenalty + sensitivityBonus);

  const reasons = [baseReason];
  if (gesturePenalty > 0)   reasons.push(`No user click/gesture detected (+${gesturePenalty})`);
  if (originPenalty > 0)    reasons.push(`Initiated by 3rd-party script/frame: ${thirdPartyLabel} (+${originPenalty})`);
  if (sensitivityBonus > 0) reasons.push(`High-sensitivity API (+${sensitivityBonus})`);

  const { label: severity, color: severityColor } = getSeverity(score);
  return { score, severity, severityColor, reasons };
}

async function scoreEvent(event, matrix, senderTabUrl = "") {
  const pageHostname = safeHostname(event.pageUrl);
  const topHostname  = safeHostname(senderTabUrl) || pageHostname;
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

    const scriptIsThirdParty = areDifferentOrigins(initiatorHostname, pageHostname);
    const iframeIsThirdParty = Boolean(
      event.isInIframe &&
      topHostname &&
      pageHostname &&
      areDifferentOrigins(pageHostname, topHostname)
    );
    const isThirdParty = scriptIsThirdParty || iframeIsThirdParty;
    const thirdPartyLabel = iframeIsThirdParty && !scriptIsThirdParty
      ? pageHostname
      : (initiatorHostname || pageHostname);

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
      thirdPartyLabel
    });

    const needsLlmVerification = matrixVerdict !== "Expected";

    const result = {
      permKey,
      category,
      matrixVerdict,
      score: computed.score,
      severity: computed.severity,
      severityColor: computed.severityColor,
      reasons: computed.reasons,
      isThirdParty,
      thirdPartyLabel,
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
  return enqueueTabStorage(tabId, async () => {
    const key = `tabEvents_${tabId}`;
    const result = await chrome.storage.session.get(key);
    const events = result[key] || [];
    const idx = events.findIndex((ev) => ev.id === eventId);
    if (idx === -1) return false;

    events[idx] = updater(events[idx]);
    await chrome.storage.session.set({ [key]: events });
    await updateBadge(tabId);
    return true;
  });
}

async function notifyOverlayIfNeeded(tabId, event, previousScore = null, senderTabUrl = "") {
  const trustHostname = safeHostname(senderTabUrl) || safeHostname(event?.pageUrl);
  const trusted = await isDomainTrusted(trustHostname);
  if (trusted) return;

  if ((event?.score ?? 0) >= EXCESSIVE_THRESHOLD) {
    chrome.tabs
      .sendMessage(
        tabId,
        { type: "PERM_GUARD_SHOW_BANNER", event },
        { frameId: 0 }
      )
      .catch(() => {});
    return;
  }

  if (previousScore !== null && previousScore >= EXCESSIVE_THRESHOLD) {
    chrome.tabs
      .sendMessage(
        tabId,
        { type: "PERM_GUARD_DISMISS_BANNER", eventId: event.id },
        { frameId: 0 }
      )
      .catch(() => {});
  }
}

async function getOrFetchLlmVerdict(inFlightKey, payload) {
  if (inFlightLlmRequests.has(inFlightKey)) {
    return inFlightLlmRequests.get(inFlightKey);
  }

  const requestPromise = (async () => {
    try {
      return await fetchLlmVerdict(payload);
    } finally {
      inFlightLlmRequests.delete(inFlightKey);
    }
  })();

  inFlightLlmRequests.set(inFlightKey, requestPromise);
  return requestPromise;
}

async function runLayer3Verification(tabId, eventId, event, scoreResult, senderTabUrl = "") {
  const pageHostname = safeHostname(event.pageUrl);
  const pagePath     = safePathname(event.pageUrl);
  const normalizedApi = scoreResult.permKey || event.api;
  const inFlightKey = `${pageHostname}|${pagePath}|${normalizedApi}`;

  try {
    let llmResult = await getCachedLlmVerdict(pageHostname, pagePath, normalizedApi);

    if (!llmResult) {
      llmResult = await getOrFetchLlmVerdict(inFlightKey, {
        domain: pageHostname || "localhost",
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

    const noUserGesture = !event.hasUserGesture;

    const recomputed = computeScoreFromVerdict({
      verdict: llmResult.verdict,
      baseReason: llmResult.reason || `AI verdict: ${llmResult.verdict}`,
      permKey: scoreResult.permKey,
      noUserGesture,
      isThirdParty: scoreResult.isThirdParty,
      thirdPartyLabel: scoreResult.thirdPartyLabel
    });

    let updatedEvent = null;
    await updateStoredEvent(tabId, eventId, (existing) => {
      updatedEvent = {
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
      };
      return updatedEvent;
    });

    if (updatedEvent) {
      await notifyOverlayIfNeeded(tabId, updatedEvent, scoreResult.score, senderTabUrl);
    }

    console.log(
      `[PermissionGuard:BG] Layer 3 verified tab=${tabId} api=${event.api}`,
      `verdict=${llmResult.verdict} score=${recomputed.score}`
    );
  } catch (err) {
    console.warn("[PermissionGuard:BG] Layer 3 fallback (backend offline/error):", err?.message || err);
    let fallbackEvent = null;
    await updateStoredEvent(tabId, eventId, (existing) => {
      fallbackEvent = {
        ...existing,
        llmStatus: "fallback"
      };
      return fallbackEvent;
    }).catch(() => {});

    if (fallbackEvent) {
      await notifyOverlayIfNeeded(tabId, fallbackEvent, null, senderTabUrl);
    }
  }
}

// ── Badge Updater (Permission Guard Always Has Priority) ───────────────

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

// ── Terms & Conditions Analyzer Helpers ────────────────────────────────

function hasUsableClauses(text) {
  if (!text) return false;
  return filterRelevantClauses(text).clauses.length >= 1;
}

async function fetchPolicyViaWorker(url) {
  const response = await fetch(url, {
    method: "GET",
    credentials: "include",
    redirect: "follow"
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const html = await response.text();
  return extractTextFromHtml(html);
}

function fetchPolicyViaContentScript(tabId, url) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, { type: "TERMS_FETCH_SAME_ORIGIN_HTML", url }, (resp) => {
      if (chrome.runtime.lastError || !resp?.ok) {
        reject(new Error(chrome.runtime.lastError?.message || resp?.error || "Same-origin fetch failed"));
        return;
      }
      resolve(extractTextFromHtml(resp.html || ""));
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchRenderedPolicyInBackgroundTab(url) {
  let tempTab = null;
  try {
    tempTab = await chrome.tabs.create({ url, active: false });
    const tabId = tempTab.id;

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      };
      const onUpdated = (updatedId, info) => {
        if (updatedId === tabId && info.status === "complete") {
          done();
        }
      };
      chrome.tabs.onUpdated.addListener(onUpdated);
      setTimeout(done, 5500);
    });

    await delay(900);

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => (document.body ? document.body.innerText : "")
    });

    const text = (results?.[0]?.result || "").trim();
    if (BOT_GATE_REGEX.test(text) && !hasUsableClauses(text)) {
      return { text: "", blockedByBotGate: true };
    }
    return { text, blockedByBotGate: false };
  } finally {
    if (tempTab?.id) {
      try {
        await chrome.tabs.remove(tempTab.id);
      } catch {
        // Tab already closed
      }
    }
  }
}

function buildTermsFallbackCandidates(siteContext, policyLinks) {
  if (Array.isArray(policyLinks) && policyLinks.length > 0) {
    return policyLinks;
  }
  const origin = getNormalizedOrigin(siteContext);
  if (!origin) return [];
  return [
    { url: `${origin}/privacy`, label: "Privacy Policy", type: "privacy" },
    { url: `${origin}/privacy-policy`, label: "Privacy Policy", type: "privacy" },
    { url: `${origin}/policies/privacy-policy`, label: "Privacy Policy", type: "privacy" },
    { url: `${origin}/terms`, label: "Terms of Service", type: "terms" }
  ];
}

async function resolvePolicyText(scanPayload, candidates) {
  const { siteContext = {}, inlineText = "", tabId = null } = scanPayload || {};
  let resolvedPolicyUrl = candidates[0]?.url || siteContext.url || "";

  if (inlineText && hasUsableClauses(inlineText)) {
    return {
      policyText: inlineText,
      resolvedPolicyUrl: siteContext.url || resolvedPolicyUrl,
      blockedByBotGate: false
    };
  }

  let blockedByBotGate = false;
  const origin = getNormalizedOrigin(siteContext);

  for (const link of candidates.slice(0, 3)) {
    try {
      const workerText = await fetchPolicyViaWorker(link.url);
      if (hasUsableClauses(workerText)) {
        return { policyText: workerText, resolvedPolicyUrl: link.url, blockedByBotGate: false };
      }
    } catch {
      // Continue to same-origin or rendered tab fallback
    }

    if (tabId && origin && link.url.toLowerCase().startsWith(origin)) {
      try {
        const sameOriginText = await fetchPolicyViaContentScript(tabId, link.url);
        if (hasUsableClauses(sameOriginText)) {
          return { policyText: sameOriginText, resolvedPolicyUrl: link.url, blockedByBotGate: false };
        }
      } catch {
        // Continue to rendered tab fallback
      }
    }

    try {
      const rendered = await fetchRenderedPolicyInBackgroundTab(link.url);
      if (rendered.blockedByBotGate) {
        blockedByBotGate = true;
        resolvedPolicyUrl = link.url;
        continue;
      }
      if (hasUsableClauses(rendered.text)) {
        return { policyText: rendered.text, resolvedPolicyUrl: link.url, blockedByBotGate: false };
      }
    } catch {
      // Try next candidate
    }
  }

  return {
    policyText: "",
    resolvedPolicyUrl,
    blockedByBotGate
  };
}

async function runTermsAnalysisFromScan(scanPayload) {
  const { siteContext = {}, policyLinks = [], inlineText = "", forceRefresh = false } = scanPayload || {};
  const origin = getNormalizedOrigin(siteContext);
  const candidates = buildTermsFallbackCandidates(siteContext, policyLinks);
  const candidateUrls = [
    ...candidates.map((c) => c.url),
    ...(inlineText && siteContext.url ? [siteContext.url] : [])
  ].filter(Boolean);

  return termsSessionCache.getOrRun({
    origin,
    candidatePolicyUrls: candidateUrls,
    forceRefresh: Boolean(forceRefresh),
    runFn: async () => {
      const { policyText, resolvedPolicyUrl, blockedByBotGate } = await resolvePolicyText(scanPayload, candidates);

      // Route Terms LLM calls through backend/ (/api/analyze-terms), falling back locally if offline
      const analysis = await analyzePolicy({
        text: policyText,
        siteContext,
        apiConfig: {
          backendEndpoint: TERMS_API_URL,
          timeoutMs: LLM_TIMEOUT_MS
        }
      });

      if (analysis.status === "unavailable" && blockedByBotGate) {
        analysis.missing_or_unclear = [
          'This site uses anti-bot protection on its policy page. Click "View full policy" below to open it directly, then analyze on that tab.'
        ];
      } else if (analysis.status === "unavailable" && candidates.length > 0 && !policyText) {
        analysis.missing_or_unclear = [
          'P.R.I.S.M. found a policy link but could not read its text automatically. Click "View full policy" below or paste the policy text.'
        ];
      }

      return {
        analysis,
        policyUrl: resolvedPolicyUrl,
        siteContext: {
          ...siteContext,
          origin
        },
        discoveredLinks: candidates
      };
    }
  });
}

async function clearTermsCacheOnly() {
  const all = await chrome.storage.session.get(null);
  const keysToRemove = Object.keys(all).filter(
    (k) => k.startsWith("sg_policy_v1:") || k.startsWith("sg_origin_idx_v1:")
  );
  if (keysToRemove.length > 0) {
    await chrome.storage.session.remove(keysToRemove);
  }
}

// ── Site Hygiene (Unused Site Permission Reminders) ────────────────────

const PERMISSION_LABELS = {
  camera: "Camera",
  microphone: "Microphone",
  geolocation: "Location",
  notifications: "Notifications",
  clipboard: "Clipboard",
  logged_in: "Logged In"
};

const AUTH_FLOW_TTL_MS = 2 * 60 * 1000;
const recentAuthFlows = new Map(); // registrableDomain -> timestamp

const AUTH_URL_RE = /^(?:account|accounts|login|signin|auth|sso|id)\.|\/(?:login|signin|sign-in|log-in|oauth|authorize)(?:[/?#]|$)/i;
const COOKIE_IGNORE_RE = /^(?:_ga|_gid|_gat|_gcl|_fbp|_fbc|__cf|cf_|awsalb|optanon|onetrust|cookieconsent|cc_cookie|euconsent|intercom|hubspot|amplitude|mixpanel|mp_|ajs_|_hj|datadome|ak_bmsc|bm_sz|bm_sv|csrf|xsrf|_csrf|__cf_bm|nid|aec|socs|consent|geoip|wmf-|__stripe|ts01|incap_ses|visid_incap)/i;
const STRONG_AUTH_COOKIE_RE = /(?:^|[._-])(?:auth|authn|authz|user_?session|logged_?in|sso|oidc|oauth|jwt|id_?token|access_?token|refresh_?token|remember_?(?:me|token)|next-auth|gh_sess|dotcom_user|__host-.*(?:auth|sess|tok)|__secure-.*(?:auth|sess|tok)|mdb[-_].*(?:auth|sess|tok)|atlas[-_].*(?:auth|sess|tok))(?:$|[._-])/i;
const GENERIC_SESSION_COOKIE_RE = /(?:^|[._-])(?:session|sess|sessid|sid|login|connect\.sid|phpsessid|jsessionid|asp\.net_sessionid|__session)(?:$|[._-])/i;
const FALSY_COOKIE_VALUES = new Set(["", "0", "false", "no", "null", "undefined", "none", "logged_out"]);

function isAuthPageUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    return AUTH_URL_RE.test(`${parsed.hostname}${parsed.pathname}`);
  } catch (_) {
    return false;
  }
}

function recordAuthFlow(urlOrHost) {
  const host = urlOrHost?.includes("://") ? safeHostname(urlOrHost) : String(urlOrHost || "");
  const root = registrableDomain(host);
  if (root) {
    recentAuthFlows.set(root, Date.now());
  }
}

function hasRecentAuthFlow(hostname) {
  const root = registrableDomain(hostname);
  if (!root) return false;
  const ts = recentAuthFlows.get(root);
  if (!ts) return false;
  if (Date.now() - ts > AUTH_FLOW_TTL_MS) {
    recentAuthFlows.delete(root);
    return false;
  }
  return true;
}

async function detectAuthenticatedLogin({ url, hostname, loginSignals = {} }) {
  if (!url || !hostname) return false;
  if (loginSignals.hasPasswordField || loginSignals.isAuthPage || isAuthPageUrl(url)) {
    return false;
  }

  let hasStrongAuthCookie = false;
  let hasGenericSessionCookie = false;
  let hasNonIgnoredHttpOnlyCookie = false;

  try {
    if (chrome.cookies?.getAll) {
      const cookies = await chrome.cookies.getAll({ url });
      const nowSec = Date.now() / 1000;

      for (const c of cookies) {
        if (!c?.name || COOKIE_IGNORE_RE.test(c.name)) continue;
        if (c.expirationDate && c.expirationDate < nowSec) continue;
        const val = String(c.value ?? "").trim().toLowerCase();
        if (FALSY_COOKIE_VALUES.has(val)) continue;

        if (STRONG_AUTH_COOKIE_RE.test(c.name)) {
          hasStrongAuthCookie = true;
        } else if (GENERIC_SESSION_COOKIE_RE.test(c.name)) {
          hasGenericSessionCookie = true;
        }
        if (c.httpOnly) {
          hasNonIgnoredHttpOnlyCookie = true;
        }
      }
    }
  } catch (_) {
    // Fallback cleanly to DOM/storage/flow signals if cookie API fails
  }

  if (hasStrongAuthCookie) return true;
  if (loginSignals.hasStorageAuthKey) return true;

  const hasDomAuthSignal = Boolean(loginSignals.hasLogoutControl || loginSignals.hasAccountUi);
  const recentFlow = hasRecentAuthFlow(hostname);

  if (hasGenericSessionCookie && (hasDomAuthSignal || recentFlow || hasNonIgnoredHttpOnlyCookie)) {
    return true;
  }

  if (hasNonIgnoredHttpOnlyCookie && (hasDomAuthSignal || recentFlow)) {
    return true;
  }

  if (loginSignals.hasLogoutControl && (hasGenericSessionCookie || hasNonIgnoredHttpOnlyCookie || recentFlow)) {
    return true;
  }

  return false;
}

function buildStaleNotificationMessage(site, daysUnused) {
  const perms = Array.isArray(site.permissions) ? site.permissions : [];
  const isLoggedIn = perms.includes("logged_in");
  const browserPerms = perms.filter((p) => p !== "logged_in");
  const permText = formatPermissionSummary(browserPerms);

  if (isLoggedIn && browserPerms.length > 0) {
    return `You haven't visited ${site.hostname} in ${daysUnused} days. You may still be logged in and it has ${permText} access. Review or log out?`;
  }
  if (isLoggedIn) {
    return `You haven't visited ${site.hostname} in ${daysUnused} days, and you may still be logged in. Review site data or log out?`;
  }
  return `You haven't visited ${site.hostname} in ${daysUnused} days, but it still has ${permText || "browser"} access. Review permissions or log out?`;
}

function formatPermissionSummary(permissions = []) {
  return permissions
    .map((p) => PERMISSION_LABELS[p] || p)
    .join(", ");
}

function enqueueHygieneStorage(fn) {
  const next = hygieneStorageQueue.then(fn, fn);
  hygieneStorageQueue = next.catch(() => {});
  return next;
}

function parseHttpOrigin(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return null;
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return {
      origin: parsed.origin,
      hostname: parsed.hostname
    };
  } catch (_) {
    return null;
  }
}

async function readHygieneState() {
  const data = await chrome.storage.local.get([TRACKED_SITES_KEY, HYGIENE_SETTINGS_KEY]);
  const trackedSites =
    data[TRACKED_SITES_KEY] && typeof data[TRACKED_SITES_KEY] === "object"
      ? data[TRACKED_SITES_KEY]
      : {};
  const rawSettings =
    data[HYGIENE_SETTINGS_KEY] && typeof data[HYGIENE_SETTINGS_KEY] === "object"
      ? data[HYGIENE_SETTINGS_KEY]
      : {};
  const staleDaysNum = Number(rawSettings.staleDays);
  const hygieneSettings = {
    staleDays: Number.isFinite(staleDaysNum) && staleDaysNum > 0 ? staleDaysNum : DEFAULT_HYGIENE_SETTINGS.staleDays,
    notificationsEnabled:
      typeof rawSettings.notificationsEnabled === "boolean"
        ? rawSettings.notificationsEnabled
        : DEFAULT_HYGIENE_SETTINGS.notificationsEnabled
  };
  return { trackedSites, hygieneSettings };
}

function computeStaleCount(trackedSites, hygieneSettings, now = Date.now()) {
  const thresholdMs = hygieneSettings.staleDays * DAY_MS;
  let count = 0;
  for (const site of Object.values(trackedSites || {})) {
    if (!site || typeof site !== "object") continue;
    if (now - (site.lastVisited || 0) >= thresholdMs && now >= (site.snoozedUntil || 0)) {
      count += 1;
    }
  }
  return count;
}

async function upsertTrackedSite({ origin, hostname, permissionsToAdd = [], now = Date.now() }) {
  const parsed = parseHttpOrigin(origin);
  if (!parsed) return null;
  const cleanPerms = Array.from(
    new Set(
      (permissionsToAdd || [])
        .map((p) => String(p || "").trim().toLowerCase())
        .filter((p) => p && p !== "permissions_query" && p !== "unknown")
    )
  );
  if (cleanPerms.length === 0) return null;

  return enqueueHygieneStorage(async () => {
    const { trackedSites } = await readHygieneState();
    const existing = trackedSites[parsed.origin];
    const mergedPerms = Array.from(
      new Set([...(existing?.permissions || []), ...cleanPerms])
    );

    trackedSites[parsed.origin] = {
      origin: parsed.origin,
      hostname: hostname || parsed.hostname || existing?.hostname || parsed.origin,
      permissions: mergedPerms,
      firstSeen: existing?.firstSeen || now,
      lastVisited: now,
      snoozedUntil: existing?.snoozedUntil || 0,
      lastNotifiedAt: existing?.lastNotifiedAt || 0
    };

    await chrome.storage.local.set({ [TRACKED_SITES_KEY]: trackedSites });
    return trackedSites[parsed.origin];
  });
}

async function refreshTrackedSiteVisit(urlStr) {
  const parsed = parseHttpOrigin(urlStr);
  if (!parsed) return;

  return enqueueHygieneStorage(async () => {
    const { trackedSites } = await readHygieneState();
    const existing = trackedSites[parsed.origin];
    if (!existing) return;

    const now = Date.now();
    // Avoid redundant storage writes within 60 seconds for the same site
    if (now - (existing.lastVisited || 0) < 60000) return;

    trackedSites[parsed.origin] = {
      ...existing,
      lastVisited: now
    };
    await chrome.storage.local.set({ [TRACKED_SITES_KEY]: trackedSites });
  });
}

async function snoozeTrackedSite(origin) {
  if (!origin) return null;
  return enqueueHygieneStorage(async () => {
    const { trackedSites, hygieneSettings } = await readHygieneState();
    const existing = trackedSites[origin];
    if (existing) {
      const now = Date.now();
      trackedSites[origin] = {
        ...existing,
        lastVisited: now,
        snoozedUntil: now + hygieneSettings.staleDays * DAY_MS
      };
      await chrome.storage.local.set({ [TRACKED_SITES_KEY]: trackedSites });
    }
    return {
      trackedSites,
      hygieneSettings,
      staleCount: computeStaleCount(trackedSites, hygieneSettings)
    };
  });
}

async function removeTrackedSite(origin) {
  if (!origin) return null;
  return enqueueHygieneStorage(async () => {
    const { trackedSites, hygieneSettings } = await readHygieneState();
    delete trackedSites[origin];
    await chrome.storage.local.set({ [TRACKED_SITES_KEY]: trackedSites });
    return {
      trackedSites,
      hygieneSettings,
      staleCount: computeStaleCount(trackedSites, hygieneSettings)
    };
  });
}

function openSiteSettings(origin) {
  if (!origin) return Promise.resolve();
  return chrome.tabs.create({
    url: `chrome://settings/content/siteDetails?site=${encodeURIComponent(origin)}`
  });
}

async function checkStaleSites({ forceNotify = false } = {}) {
  return enqueueHygieneStorage(async () => {
    const { trackedSites, hygieneSettings } = await readHygieneState();
    const now = Date.now();
    const staleThresholdMs = hygieneSettings.staleDays * DAY_MS;
    let mutated = false;
    let staleCount = 0;

    for (const site of Object.values(trackedSites)) {
      if (!site || typeof site !== "object") continue;
      const elapsed = now - (site.lastVisited || 0);
      const isStale = elapsed >= staleThresholdMs && now >= (site.snoozedUntil || 0);
      if (!isStale) continue;

      staleCount += 1;

      const cooldownPassed = now - (site.lastNotifiedAt || 0) >= NOTIFY_COOLDOWN_MS;
      if (hygieneSettings.notificationsEnabled && (forceNotify || cooldownPassed)) {
        const daysUnused = Math.max(1, Math.floor(elapsed / DAY_MS));
        const notifId = `stale|${site.origin}`;

        try {
          await chrome.notifications.create(notifId, {
            type: "basic",
            iconUrl: chrome.runtime.getURL("icons/icon128.png"),
            title: "Unused Site Still Has Access",
            message: buildStaleNotificationMessage(site, daysUnused),
            buttons: [
              { title: "Review & Revoke" },
              { title: "Keep / Snooze" }
            ],
            priority: 1
          });
          site.lastNotifiedAt = now;
          mutated = true;
        } catch (err) {
          console.warn("[PermissionGuard:BG] Notification error:", err);
        }
      }
    }

    if (mutated) {
      await chrome.storage.local.set({ [TRACKED_SITES_KEY]: trackedSites });
    }

    return { trackedSites, hygieneSettings, staleCount };
  });
}

async function ensureHygieneAlarm() {
  try {
    const existing = await chrome.alarms.get(HYGIENE_ALARM_NAME);
    if (!existing) {
      chrome.alarms.create(HYGIENE_ALARM_NAME, {
        periodInMinutes: HYGIENE_ALARM_PERIOD_MINUTES
      });
    }
  } catch (err) {
    console.warn("[PermissionGuard:BG] Failed to register hygiene alarm:", err);
  }
}

chrome.runtime.onInstalled?.addListener(() => {
  ensureHygieneAlarm();
});

chrome.runtime.onStartup?.addListener(() => {
  ensureHygieneAlarm();
});

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name === HYGIENE_ALARM_NAME) {
    checkStaleSites({ forceNotify: false }).catch(() => {});
  }
});

chrome.notifications?.onButtonClicked?.addListener((notificationId, buttonIndex) => {
  if (!notificationId?.startsWith("stale|")) return;
  const origin = notificationId.slice("stale|".length);

  if (buttonIndex === 0) {
    openSiteSettings(origin).catch(() => {});
  } else if (buttonIndex === 1) {
    snoozeTrackedSite(origin).catch(() => {});
  }
  chrome.notifications.clear(notificationId).catch(() => {});
});

chrome.notifications?.onClicked?.addListener((notificationId) => {
  if (!notificationId?.startsWith("stale|")) return;
  const origin = notificationId.slice("stale|".length);
  openSiteSettings(origin).catch(() => {});
  chrome.notifications.clear(notificationId).catch(() => {});
});

// ── Message Handler ────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  // Phase 1 keepalive ping
  if (message.type === "PERM_GUARD_PING") {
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

  // Phase 2–6 permission events
  if (message.type === "PERM_GUARD_EVENT") {
    const tabId = sender.tab?.id;
    if (tabId == null) {
      sendResponse({ ok: false, error: "no tab id" });
      return false;
    }

    const event = message.data;
    const eventId = crypto.randomUUID();
    const senderTabUrl = sender.tab?.url || "";

    (async () => {
      try {
        const matrix        = await loadMatrix();
        const scoreResult   = await scoreEvent(event, matrix, senderTabUrl);
        const enrichedEvent = Object.assign({ id: eventId }, event, scoreResult);

        console.log(
          `[PermissionGuard:BG] tab=${tabId} api=${event.api}`,
          `score=${enrichedEvent.score} severity=${enrichedEvent.severity}`,
          `category=${enrichedEvent.category} 3rd=${enrichedEvent.isThirdParty}`,
          `needsLlm=${enrichedEvent.needsLlmVerification}`
        );

        await enqueueTabStorage(tabId, async () => {
          const key = `tabEvents_${tabId}`;
          const result = await chrome.storage.session.get(key);
          const events = result[key] || [];
          events.push(enrichedEvent);
          if (events.length > MAX_EVENTS_PER_TAB) {
            events.splice(0, events.length - MAX_EVENTS_PER_TAB);
          }
          await chrome.storage.session.set({ [key]: events });
          await updateBadge(tabId);
        });

        await notifyOverlayIfNeeded(tabId, enrichedEvent, null, senderTabUrl);

        // Site Hygiene: record non-passive permission usage for this origin
        if (scoreResult.permKey !== "permissions_query") {
          const requestedPerms = normalizeApi(event).map((p) => p.permKey);
          const parsedSite = parseHttpOrigin(senderTabUrl || event.pageUrl);
          if (parsedSite) {
            upsertTrackedSite({
              origin: parsedSite.origin,
              hostname: parsedSite.hostname,
              permissionsToAdd: requestedPerms
            }).catch(() => {});
          }
        }

        if (scoreResult.needsLlmVerification) {
          await runLayer3Verification(tabId, eventId, event, scoreResult, senderTabUrl);
        }

        sendResponse({ ok: true, id: eventId });
      } catch (err) {
        console.error("[PermissionGuard:BG] Scoring pipeline error:", err);
        sendResponse({ ok: false, error: String(err) });
      }
    })();

    return true;
  }

  // Phase 5: Trusted Sites & Tab Clear
  if (message.type === "PERM_GUARD_TRUST_DOMAIN") {
    addTrustedDomain(message.domain)
      .then((trustedDomains) => sendResponse({ ok: true, trustedDomains }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === "PERM_GUARD_UNTRUST_DOMAIN") {
    removeTrustedDomain(message.domain)
      .then((trustedDomains) => sendResponse({ ok: true, trustedDomains }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === "PERM_GUARD_CLEAR_TAB") {
    const targetTabId = message.tabId ?? sender.tab?.id;
    if (targetTabId == null) {
      sendResponse({ ok: false, error: "no tab id" });
      return false;
    }

    enqueueTabStorage(targetTabId, () =>
      Promise.all([
        chrome.storage.session.remove(`tabEvents_${targetTabId}`),
        chrome.action.setBadgeText({ text: "", tabId: targetTabId })
      ])
    )
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  // Terms & Conditions Analyzer handlers (namespaced TERMS_*)
  if (message.type === "TERMS_ANALYZE_SCAN_PAYLOAD") {
    runTermsAnalysisFromScan(message.payload)
      .then((result) => sendResponse({ ok: true, data: result }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || "Analysis failed" }));
    return true;
  }

  if (message.type === "TERMS_ANALYZE_RAW_TEXT") {
    analyzePolicy({
      text: message.payload?.text || "",
      siteContext: message.payload?.siteContext || {},
      apiConfig: {
        backendEndpoint: TERMS_API_URL,
        timeoutMs: LLM_TIMEOUT_MS
      }
    })
      .then((analysis) => sendResponse({ ok: true, data: { analysis, fromCache: false } }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || "Analysis failed" }));
    return true;
  }

  if (message.type === "TERMS_CLEAR_CACHE") {
    clearTermsCacheOnly()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  // Site Hygiene (Unused Site Permission & Login Reminders) handlers
  if (message.type === "PERM_GUARD_LOGIN_ATTEMPT") {
    recordAuthFlow(message.hostname || message.origin || message.url);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "PERM_GUARD_GRANTED_SNAPSHOT") {
    const perms = Array.isArray(message.grantedPermissions) ? [...message.grantedPermissions] : [];
    const targetUrl = message.url || sender.tab?.url || message.origin || "";
    const targetHost = message.hostname || safeHostname(targetUrl);

    (async () => {
      const isLoggedIn = await detectAuthenticatedLogin({
        url: targetUrl,
        hostname: targetHost,
        loginSignals: message.loginSignals || {}
      });
      if (isLoggedIn) {
        perms.push("logged_in");
      }
      if (perms.length === 0) {
        return { ok: true, skipped: true };
      }
      const entry = await upsertTrackedSite({
        origin: message.origin,
        hostname: targetHost,
        permissionsToAdd: perms
      });
      return { ok: true, entry };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === "PERM_GUARD_SCAN_ACTIVE_HYGIENE") {
    const targetTabId = message.tabId;
    const targetUrl = message.url || "";
    (async () => {
      const parsed = parseHttpOrigin(targetUrl);
      if (!parsed) return { ok: true, skipped: true };

      if (targetTabId != null) {
        try {
          const snapResp = await chrome.tabs.sendMessage(
            targetTabId,
            { type: "PERM_GUARD_REQUEST_HYGIENE_SNAPSHOT" },
            { frameId: 0 }
          );
          if (snapResp?.ok) {
            return { ok: true, via: "content_script" };
          }
        } catch (_) {
          // Tab was likely open before extension reload; fall back to cookie inspection below
        }
      }

      const isLoggedIn = await detectAuthenticatedLogin({
        url: targetUrl,
        hostname: parsed.hostname,
        loginSignals: {}
      });
      if (isLoggedIn) {
        await upsertTrackedSite({
          origin: parsed.origin,
          hostname: parsed.hostname,
          permissionsToAdd: ["logged_in"]
        });
      }
      return { ok: true, via: "cookies_fallback", isLoggedIn };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === "PERM_GUARD_GET_HYGIENE") {
    enqueueHygieneStorage(async () => {
      const { trackedSites, hygieneSettings } = await readHygieneState();
      return {
        ok: true,
        trackedSites,
        hygieneSettings,
        staleCount: computeStaleCount(trackedSites, hygieneSettings)
      };
    })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === "PERM_GUARD_UPDATE_HYGIENE_SETTINGS") {
    enqueueHygieneStorage(async () => {
      const { trackedSites, hygieneSettings } = await readHygieneState();
      const updated = {
        staleDays: Number.isFinite(Number(message.staleDays)) && Number(message.staleDays) > 0
          ? Number(message.staleDays)
          : hygieneSettings.staleDays,
        notificationsEnabled:
          typeof message.notificationsEnabled === "boolean"
            ? message.notificationsEnabled
            : hygieneSettings.notificationsEnabled
      };
      await chrome.storage.local.set({ [HYGIENE_SETTINGS_KEY]: updated });
      return {
        ok: true,
        hygieneSettings: updated,
        staleCount: computeStaleCount(trackedSites, updated)
      };
    })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === "PERM_GUARD_SNOOZE_SITE") {
    snoozeTrackedSite(message.origin)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === "PERM_GUARD_REMOVE_TRACKED_SITE") {
    removeTrackedSite(message.origin)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === "PERM_GUARD_OPEN_SITE_SETTINGS") {
    openSiteSettings(message.origin)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === "PERM_GUARD_SIMULATE_STALE") {
    (async () => {
      await enqueueHygieneStorage(async () => {
        const { trackedSites } = await readHygieneState();
        const now = Date.now();
        const keys = Object.keys(trackedSites);

        if (keys.length > 0) {
          const targetKey = keys[0];
          trackedSites[targetKey] = {
            ...trackedSites[targetKey],
            lastVisited: now - 35 * DAY_MS,
            snoozedUntil: 0,
            lastNotifiedAt: 0
          };
        } else {
          const sampleOrigin = "https://old-unused-site.example";
          trackedSites[sampleOrigin] = {
            origin: sampleOrigin,
            hostname: "old-unused-site.example",
            permissions: ["camera", "geolocation"],
            firstSeen: now - 40 * DAY_MS,
            lastVisited: now - 35 * DAY_MS,
            snoozedUntil: 0,
            lastNotifiedAt: 0
          };
        }
        await chrome.storage.local.set({ [TRACKED_SITES_KEY]: trackedSites });
      });

      const res = await checkStaleSites({ forceNotify: true });
      return { ok: true, ...res };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  return false;
});

// ── Tab Lifecycle Cleanup & Activity Refresh ───────────────────────────

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueueTabStorage(tabId, () =>
    Promise.all([
      chrome.storage.session.remove(`tabEvents_${tabId}`),
      chrome.action.setBadgeText({ text: "", tabId })
    ])
  ).catch(() => {});
  console.log(`[PermissionGuard:BG] Cleared events for closed tab ${tabId}`);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading") {
    enqueueTabStorage(tabId, () =>
      Promise.all([
        chrome.storage.session.remove(`tabEvents_${tabId}`),
        chrome.action.setBadgeText({ text: "", tabId })
      ])
    ).catch(() => {});
    console.log(`[PermissionGuard:BG] Cleared events for navigating tab ${tabId}`);
  } else if (changeInfo.status === "complete" && tab?.url) {
    if (isAuthPageUrl(tab.url)) {
      recordAuthFlow(tab.url);
    }
    refreshTrackedSiteVisit(tab.url).catch(() => {});
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs
    .get(tabId)
    .then((tab) => {
      if (tab?.url) {
        return refreshTrackedSiteVisit(tab.url);
      }
    })
    .catch(() => {});
});
