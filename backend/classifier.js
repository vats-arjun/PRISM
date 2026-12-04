import { GoogleGenAI } from "@google/genai";
import { buildAnalysisPrompt, normalizeAnalysisResult } from "../extension/terms-analyzer/promptSchema.js";
import { filterRelevantClauses } from "../extension/terms-analyzer/clauseFilter.js";
import { analyzeClausesLocally } from "../extension/terms-analyzer/localAnalyzer.js";

const VALID_CATEGORIES = new Set([
  "News/Blog",
  "E-Commerce",
  "Communication",
  "Maps/Delivery",
  "Productivity",
  "Social Media",
  "Entertainment",
  "Finance/Banking",
  "Developer/Tools",
  "Unknown"
]);

const VALID_VERDICTS = new Map([
  ["expected", "Expected"],
  ["conditional", "Conditional"],
  ["excessive", "Excessive"]
]);

function normalizeCategory(value) {
  if (typeof value !== "string") return "Unknown";
  const trimmed = value.trim();
  return VALID_CATEGORIES.has(trimmed) ? trimmed : "Unknown";
}

function normalizeVerdict(value) {
  if (typeof value !== "string") return "Conditional";
  return VALID_VERDICTS.get(value.trim().toLowerCase()) || "Conditional";
}

function normalizeConfidence(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0.5;
  return Math.max(0, Math.min(1, num));
}

function normalizeReason(value) {
  if (typeof value !== "string" || !value.trim()) {
    return "Classified based on page context and requested API.";
  }
  const clean = value.trim().replace(/\s+/g, " ");
  return clean.length > 140 ? `${clean.slice(0, 137)}...` : clean;
}

function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error("Classification request aborted"));
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error("Classification request aborted"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseJsonResponseText(rawText) {
  const jsonText = String(rawText || "")
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  if (!jsonText) {
    throw new Error("Empty JSON response from LLM.");
  }

  return JSON.parse(jsonText);
}

function isConfiguredKey(key, placeholder) {
  return Boolean(key && key.trim() && key.trim() !== placeholder);
}

function mockClassify(payload) {
  const {
    title = "",
    description = "",
    headings = [],
    lastClickedText = "",
    requestedApi = "",
    isThirdParty = false
  } = payload || {};

  const corpus = [title, description, ...headings, lastClickedText]
    .join(" ")
    .toLowerCase();

  if (isThirdParty) {
    return {
      category: "Unknown",
      verdict: "Excessive",
      confidence: 0.93,
      reason: `Mock AI: 3rd-party origin requesting ${requestedApi} without clear need.`
    };
  }

  if (
    corpus.includes("try-on") ||
    corpus.includes("try on") ||
    corpus.includes("webcam") ||
    corpus.includes("video call") ||
    corpus.includes("meeting")
  ) {
    return {
      category: corpus.includes("video call") || corpus.includes("meeting")
        ? "Communication"
        : "E-Commerce",
      verdict: "Expected",
      confidence: 0.92,
      reason: `Mock AI: ${requestedApi} is expected for this interactive feature.`
    };
  }

  if (
    corpus.includes("map") ||
    corpus.includes("directions") ||
    corpus.includes("delivery")
  ) {
    const isGeo = requestedApi.includes("geolocation") || requestedApi.includes("permissions");
    return {
      category: "Maps/Delivery",
      verdict: isGeo ? "Expected" : "Excessive",
      confidence: 0.91,
      reason: isGeo
        ? "Mock AI: Location is needed for maps and live delivery tracking."
        : `Mock AI: ${requestedApi} is unnecessary for maps/delivery.`
    };
  }

  if (corpus.includes("checkout") || corpus.includes("news") || corpus.includes("blog")) {
    return {
      category: corpus.includes("checkout") ? "E-Commerce" : "News/Blog",
      verdict: "Excessive",
      confidence: 0.9,
      reason: `Mock AI: ${requestedApi} is excessive for a ${corpus.includes("checkout") ? "checkout" : "news"} page.`
    };
  }

  return {
    category: "Unknown",
    verdict: "Conditional",
    confidence: 0.72,
    reason: `Mock AI: ${requestedApi} intent is ambiguous on this page.`
  };
}

/**
 * Primary provider: Google Gemini with bounded retries on transient 429/503/network errors.
 */
async function callGeminiWithRetries({ systemInstruction, userPrompt, signal }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!isConfiguredKey(apiKey, "your_gemini_api_key_here")) {
    throw new Error("GEMINI_API_KEY is not configured.");
  }

  const modelName = process.env.GEMINI_MODEL || "gemini-3.8-flash";
  const parsedRetries = Number.parseInt(process.env.GEMINI_MAX_RETRIES || "3", 10);
  const maxRetries = Number.isFinite(parsedRetries) && parsedRetries >= 0 ? parsedRetries : 3;
  const maxAttempts = 1 + maxRetries;
  const ai = new GoogleGenAI({ apiKey: apiKey.trim() });

  let response;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw new Error("Classification request aborted");
    }

    try {
      const config = {
        responseMimeType: "application/json",
        temperature: 0.1
      };
      if (systemInstruction) {
        config.systemInstruction = systemInstruction;
      }

      response = await ai.models.generateContent({
        model: modelName,
        contents: userPrompt,
        config
      });
      break;
    } catch (err) {
      const status = err?.status;
      const isTransient =
        status === 429 ||
        status === 503 ||
        err?.name === "FetchError" ||
        err?.code === "ECONNRESET" ||
        err?.code === "ETIMEDOUT" ||
        err?.code === "EAI_AGAIN";

      if (!isTransient) {
        throw err;
      }

      if (attempt >= maxAttempts) {
        const exhaustedErr = new Error("Gemini temporarily unavailable");
        exhaustedErr.status = 503;
        throw exhaustedErr;
      }

      const delayMs = 500 * Math.pow(2, attempt - 1);
      console.warn(
        `[PermissionGuard:Classifier] Gemini ${status || err?.code || "network error"} ` +
        `(attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms...`
      );
      await sleepWithAbort(delayMs, signal);
    }
  }

  return parseJsonResponseText(response?.text);
}

/**
 * Fallback provider: xAI Grok API (or Groq if a gsk_ key is provided) via OpenAI-compatible chat completions.
 */
async function callGrok({ systemInstruction, userPrompt, signal }) {
  const rawKey = process.env.GROK_API_KEY || process.env.XAI_API_KEY;
  if (!isConfiguredKey(rawKey, "your_grok_api_key_here")) {
    throw new Error("GROK_API_KEY is not configured.");
  }

  const apiKey = rawKey.trim();
  const isGroqKey = apiKey.startsWith("gsk_");
  const endpoint =
    process.env.GROK_BASE_URL?.trim() ||
    (isGroqKey
      ? "https://api.groq.com/openai/v1/chat/completions"
      : "https://api.x.ai/v1/chat/completions");

  const model =
    process.env.GROK_MODEL?.trim() ||
    (isGroqKey ? "openai/gpt-oss-20b" : "grok-4.20-0309-non-reasoning");

  const messages = [];
  if (systemInstruction) {
    messages.push({ role: "system", content: systemInstruction });
  }
  messages.push({ role: "user", content: userPrompt });

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.1,
      response_format: { type: "json_object" }
    }),
    ...(signal ? { signal } : {})
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    const err = new Error(`Grok API HTTP ${response.status}${errText ? `: ${errText.slice(0, 160)}` : ""}`);
    err.status = response.status === 429 || response.status >= 500 ? 503 : response.status;
    throw err;
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  return parseJsonResponseText(content);
}

/**
 * Orchestrates provider chain: tries Gemini first, then falls back to Grok.
 */
async function generateJsonWithFallback({ systemInstruction, userPrompt, signal }) {
  const hasGemini = isConfiguredKey(process.env.GEMINI_API_KEY, "your_gemini_api_key_here");
  const hasGrok = isConfiguredKey(
    process.env.GROK_API_KEY || process.env.XAI_API_KEY,
    "your_grok_api_key_here"
  );

  if (!hasGemini && !hasGrok) {
    throw new Error("Neither GEMINI_API_KEY nor GROK_API_KEY is configured.");
  }

  let lastError = null;

  if (hasGemini) {
    try {
      const parsed = await callGeminiWithRetries({ systemInstruction, userPrompt, signal });
      return { parsed, provider: "gemini" };
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err;
      if (hasGrok) {
        console.warn(
          `[PermissionGuard:Classifier] Gemini failed (${err?.message || err}), falling back to Grok...`
        );
      }
    }
  }

  if (hasGrok) {
    try {
      const parsed = await callGrok({ systemInstruction, userPrompt, signal });
      console.log("[PermissionGuard:Classifier] Grok fallback succeeded.");
      return { parsed, provider: "grok" };
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err;
    }
  }

  if (lastError?.status === 503 || lastError?.status === 429) {
    const unavailableErr = new Error("LLM temporarily unavailable");
    unavailableErr.status = 503;
    throw unavailableErr;
  }

  throw lastError || new Error("LLM classification failed.");
}

/**
 * Evaluates whether a permission request is genuinely needed for the specific page and user action.
 * Checks Gemini first, then Grok if Gemini fails or is unavailable.
 */
export async function classifyPermission(payload, { signal } = {}) {
  if (String(process.env.MOCK_LLM).toLowerCase() === "true") {
    await sleepWithAbort(300, signal);
    return { ...mockClassify(payload), provider: "mock" };
  }

  const {
    domain = "",
    path = "/",
    title = "",
    description = "",
    headings = [],
    lastClickedText = "",
    requestedApi = "",
    isThirdParty = false,
    hasUserGesture = false
  } = payload || {};

  const systemInstruction =
    "You are a browser security and privacy auditor. Return strictly valid JSON.";

  const userPrompt = `Evaluate whether the requested browser permission is genuinely needed for THIS SPECIFIC PAGE and user action.

Context:
- Domain: ${domain}
- Path: ${path}
- Page Title: ${title}
- Meta Description: ${description}
- Headings: ${JSON.stringify(headings)}
- Last Clicked UI Element: ${lastClickedText || "(none)"}
- Requested API: ${requestedApi}
- Initiated by 3rd-Party Script: ${Boolean(isThirdParty)}
- Triggered by User Gesture: ${Boolean(hasUserGesture)}

Allowed categories:
"News/Blog", "E-Commerce", "Communication", "Maps/Delivery", "Productivity", "Social Media", "Entertainment", "Finance/Banking", "Developer/Tools", "Unknown"

Verdict definitions:
- "Expected": Clearly needed for the core feature of this specific page/action (e.g., camera for virtual try-on or video call, location for store locator/delivery map).
- "Conditional": Ambiguous or optional depending on user intent (e.g., notifications on an e-commerce store, clipboard paste helper).
- "Excessive": Unnecessary, suspicious, or mismatched with this page's purpose (e.g., camera on a checkout form or news article).

Return strictly a JSON object with this exact schema:
{
  "category": "One of the 10 categories above",
  "verdict": "Expected" | "Conditional" | "Excessive",
  "confidence": 0.0,
  "reason": "One concise sentence (max 140 chars) explaining why."
}`;

  const { parsed, provider } = await generateJsonWithFallback({
    systemInstruction,
    userPrompt,
    signal
  });

  return {
    category: normalizeCategory(parsed?.category),
    verdict: normalizeVerdict(parsed?.verdict),
    confidence: normalizeConfidence(parsed?.confidence),
    reason: normalizeReason(parsed?.reason),
    provider
  };
}

/**
 * Analyzes Terms & Conditions / Privacy Policy clauses via Gemini first, then Grok fallback.
 */
export async function analyzeTermsWithGemini(payload, { signal } = {}) {
  const { condensedText = "", siteContext = {} } = payload || {};

  if (String(process.env.MOCK_LLM).toLowerCase() === "true") {
    await sleepWithAbort(300, signal);
    const { completeness, clauses, condensedText: filteredText } = filterRelevantClauses(condensedText);
    const localRaw = analyzeClausesLocally(clauses, siteContext, completeness);
    return normalizeAnalysisResult(localRaw, filteredText || condensedText, completeness);
  }

  const { systemInstruction, userPrompt } = buildAnalysisPrompt(condensedText, siteContext);

  const { parsed } = await generateJsonWithFallback({
    systemInstruction,
    userPrompt,
    signal
  });

  return normalizeAnalysisResult(parsed, condensedText, { status: "ok" });
}
