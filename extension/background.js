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
          'Permission Guard found a policy link but could not read its text automatically. Click "View full policy" below or paste the policy text.'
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

  return false;
});

// ── Tab Lifecycle Cleanup ──────────────────────────────────────────────

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueueTabStorage(tabId, () =>
    Promise.all([
      chrome.storage.session.remove(`tabEvents_${tabId}`),
      chrome.action.setBadgeText({ text: "", tabId })
    ])
  ).catch(() => {});
  console.log(`[PermissionGuard:BG] Cleared events for closed tab ${tabId}`);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    enqueueTabStorage(tabId, () =>
      Promise.all([
        chrome.storage.session.remove(`tabEvents_${tabId}`),
        chrome.action.setBadgeText({ text: "", tabId })
      ])
    ).catch(() => {});
    console.log(`[PermissionGuard:BG] Cleared events for navigating tab ${tabId}`);
  }
});
