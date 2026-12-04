import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import { classifyPermission, analyzeTermsWithGemini } from "./classifier.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, ".env") });

const app = express();
const PORT = process.env.PORT || 4000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

// In-memory TTL cache: key -> { data, expiresAt }
const classifyCache = new Map();

app.use(cors());
app.use(express.json({ limit: "32kb" }));

function clampStr(val, maxLen) {
  if (typeof val !== "string") return "";
  return val.trim().slice(0, maxLen);
}

function sanitizeClassifyInput(body) {
  const raw = body && typeof body === "object" ? body : {};
  const headings = Array.isArray(raw.headings)
    ? raw.headings.slice(0, 5).map((h) => clampStr(String(h ?? ""), 150)).filter(Boolean)
    : [];

  return {
    domain: clampStr(raw.domain, 255),
    path: clampStr(raw.path, 512) || "/",
    title: clampStr(raw.title, 300),
    description: clampStr(raw.description, 500),
    headings,
    lastClickedText: clampStr(raw.lastClickedText, 100),
    requestedApi: clampStr(raw.requestedApi, 100),
    isThirdParty: Boolean(raw.isThirdParty),
    hasUserGesture: Boolean(raw.hasUserGesture)
  };
}

function sanitizeTermsInput(body) {
  const raw = body && typeof body === "object" ? body : {};
  const rawCtx = raw.siteContext && typeof raw.siteContext === "object" ? raw.siteContext : {};
  return {
    condensedText: clampStr(raw.condensedText, 12000),
    siteContext: {
      url: clampStr(rawCtx.url, 512),
      origin: clampStr(rawCtx.origin, 255),
      hostname: clampStr(rawCtx.hostname, 255),
      title: clampStr(rawCtx.title, 300),
      description: clampStr(rawCtx.description, 500),
      heading: clampStr(rawCtx.heading, 200)
    }
  };
}

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.post("/api/classify", async (req, res) => {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  });

  try {
    const sanitized = sanitizeClassifyInput(req.body);
    const { domain, path, requestedApi, lastClickedText } = sanitized;

    console.log(
      `[PermissionGuard:Backend] POST /api/classify domain=${domain || "(missing)"} path=${path} api=${requestedApi || "(missing)"}`
    );

    if (!domain || !requestedApi) {
      return res.status(400).json({
        error: "Missing required fields: domain and requestedApi are required."
      });
    }

    const normalizedDomain = domain.toLowerCase();
    const isLocal = LOCAL_HOSTS.has(normalizedDomain);
    const cacheKey = `${normalizedDomain}|${path}|${requestedApi}|${lastClickedText}`;

    if (!isLocal) {
      const cachedEntry = classifyCache.get(cacheKey);
      if (cachedEntry && cachedEntry.expiresAt > Date.now()) {
        console.log(
          `[PermissionGuard:Backend] -> cached verdict=${cachedEntry.data.verdict} category=${cachedEntry.data.category}`
        );
        return res.json({ ...cachedEntry.data, cached: true });
      }
      if (cachedEntry) {
        classifyCache.delete(cacheKey);
      }
    }

    const result = await classifyPermission(sanitized, { signal: controller.signal });

    if (!isLocal) {
      classifyCache.set(cacheKey, {
        data: result,
        expiresAt: Date.now() + CACHE_TTL_MS
      });
    }

    console.log(
      `[PermissionGuard:Backend] -> provider=${result.provider || "ai"} verdict=${result.verdict} category=${result.category} confidence=${result.confidence}`
    );

    return res.json({ ...result, cached: false });
  } catch (err) {
    if (controller.signal.aborted || res.writableEnded) {
      console.warn("[PermissionGuard:Backend] Client disconnected before classification completed.");
      return;
    }

    if (err?.status === 503) {
      console.warn("[PermissionGuard:Backend] LLM unavailable after retries (503).");
      return res.status(503).json({
        error: "LLM temporarily unavailable"
      });
    }

    console.error("[PermissionGuard:Backend] /api/classify error:", err);
    return res.status(500).json({
      error: err?.message || "Internal classification error"
    });
  }
});

app.post("/api/analyze-terms", async (req, res) => {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  });

  try {
    const sanitized = sanitizeTermsInput(req.body);
    const { condensedText, siteContext } = sanitized;
    const domain = (siteContext.hostname || "unknown").toLowerCase();

    console.log(
      `[PermissionGuard:Backend] POST /api/analyze-terms domain=${domain} chars=${condensedText.length}`
    );

    if (!condensedText) {
      return res.status(400).json({
        error: "Missing required field: condensedText is required."
      });
    }

    const isLocal = LOCAL_HOSTS.has(domain);
    const cacheKey = `terms|${domain}|${condensedText.slice(0, 200)}|${condensedText.length}`;

    if (!isLocal) {
      const cachedEntry = classifyCache.get(cacheKey);
      if (cachedEntry && cachedEntry.expiresAt > Date.now()) {
        console.log(`[PermissionGuard:Backend] -> cached terms conditions=${cachedEntry.data.conditions?.length ?? 0}`);
        return res.json({ ...cachedEntry.data, cached: true });
      }
      if (cachedEntry) {
        classifyCache.delete(cacheKey);
      }
    }

    const result = await analyzeTermsWithGemini(sanitized, { signal: controller.signal });

    if (!isLocal && result?.status === "ok" && Array.isArray(result.conditions) && result.conditions.length > 0) {
      classifyCache.set(cacheKey, {
        data: result,
        expiresAt: Date.now() + CACHE_TTL_MS
      });
    }

    console.log(
      `[PermissionGuard:Backend] -> terms status=${result.status} conditions=${result.conditions?.length ?? 0}`
    );

    return res.json({ ...result, cached: false });
  } catch (err) {
    if (controller.signal.aborted || res.writableEnded) {
      console.warn("[PermissionGuard:Backend] Client disconnected before terms analysis completed.");
      return;
    }

    if (err?.status === 503) {
      console.warn("[PermissionGuard:Backend] Terms LLM unavailable after retries (503).");
      return res.status(503).json({
        error: "LLM temporarily unavailable"
      });
    }

    console.error("[PermissionGuard:Backend] /api/analyze-terms error:", err);
    return res.status(500).json({
      error: err?.message || "Internal terms analysis error"
    });
  }
});

const server = app.listen(PORT, () => {
  const hasGemini = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== "your_gemini_api_key_here");
  const grokKey = (process.env.GROK_API_KEY || process.env.XAI_API_KEY || "").trim();
  const hasGrok = Boolean(grokKey && grokKey !== "your_grok_api_key_here");
  const grokMode = grokKey.startsWith("gsk_") ? "Groq" : "xAI Grok";
  console.log(`[PermissionGuard:Backend] Listening on http://localhost:${PORT}`);
  console.log(
    `[PermissionGuard:Backend] Providers -> Gemini: ${hasGemini ? "configured" : "missing"} | ` +
    `Fallback: ${hasGrok ? `${grokMode} configured` : "missing"} | ` +
    `MOCK_LLM: ${String(process.env.MOCK_LLM).toLowerCase() === "true"}`
  );
});

server.on("error", (err) => {
  if (err?.code === "EADDRINUSE") {
    console.error(
      `[PermissionGuard:Backend] Port ${PORT} is already in use. ` +
      `Another instance may already be running—stop it first or change PORT in .env.`
    );
    process.exit(1);
  }
  console.error("[PermissionGuard:Backend] Server error:", err);
  process.exit(1);
});
