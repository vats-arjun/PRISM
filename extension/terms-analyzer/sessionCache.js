/**
 * sessionCache.js
 * Session-scoped cache for verified Terms & Privacy analyses.
 * Backed by chrome.storage.session (or a compatible async storage adapter),
 * keyed by website origin + normalized policy URL, with strict validation
 * so failed, incomplete, or mismatched results are never cached.
 */

const CACHE_PREFIX = 'sg_policy_v1:';
const ORIGIN_INDEX_PREFIX = 'sg_origin_idx_v1:';
const TRACKING_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'ref',
  '_ga'
]);

/**
 * Extracts a normalized origin (protocol + host) from siteContext or URL.
 * @param {{ origin?: string, url?: string }} [siteContext]
 * @returns {string}
 */
export function getNormalizedOrigin(siteContext = {}) {
  const candidate = siteContext.origin || siteContext.url || '';
  if (!candidate) return '';
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Normalizes a policy URL by stripping hash fragments, tracking params,
 * and trailing slashes on non-root paths.
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizePolicyUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.hash = '';
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (TRACKING_QUERY_PARAMS.has(key.toLowerCase()) || key.toLowerCase().startsWith('utm_')) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    let pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.origin.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return '';
  }
}

/**
 * Builds the deterministic session cache key for a site origin + policy URL.
 * @param {string} origin
 * @param {string} policyUrl
 * @returns {string}
 */
export function buildSessionCacheKey(origin, policyUrl) {
  const normOrigin = getNormalizedOrigin({ origin });
  const normPolicy = normalizePolicyUrl(policyUrl);
  if (!normOrigin || !normPolicy) return '';
  return `${CACHE_PREFIX}${normOrigin}|${normPolicy}`;
}

/**
 * Validates that an analysis passed evidence/grounding checks and is safe to cache.
 * Never caches unavailable, partial, failed Gemini fallback, or ungrounded outputs.
 * @param {object} payload
 * @param {string} expectedOrigin
 * @returns {boolean}
 */
export function isVerifiedCacheablePayload(payload, expectedOrigin) {
  const analysis = payload?.analysis;
  if (!analysis || analysis.status !== 'ok') return false;
  if (!Array.isArray(analysis.conditions) || analysis.conditions.length === 0) return false;
  if (analysis.meta?.fallbackReason) return false;

  const payloadOrigin = getNormalizedOrigin(payload?.siteContext);
  if (!expectedOrigin || payloadOrigin !== expectedOrigin) return false;

  const normPolicyUrl = normalizePolicyUrl(payload?.policyUrl);
  if (!normPolicyUrl) return false;

  const allConditionsValid = analysis.conditions.every(
    (c) =>
      typeof c?.category === 'string' &&
      c.category.trim().length > 0 &&
      typeof c?.user_is_agreeing_to === 'string' &&
      c.user_is_agreeing_to.trim().length > 0 &&
      typeof c?.source_quote === 'string' &&
      c.source_quote.trim().length > 0
  );

  return allConditionsValid;
}

/**
 * Creates a session cache manager around chrome.storage.session (or a mock adapter).
 * Also deduplicates concurrent in-flight requests for the same site/policy key.
 * @param {{
 *   get: (keys: string | string[]) => Promise<Record<string, any>>,
 *   set: (items: Record<string, any>) => Promise<void>,
 *   remove: (keys: string | string[]) => Promise<void>
 * }} storageArea
 */
export function createSessionPolicyCache(storageArea) {
  const inFlight = new Map();

  async function getCandidateKeys(origin, candidatePolicyUrls = []) {
    const keys = [];
    for (const url of candidatePolicyUrls) {
      const key = buildSessionCacheKey(origin, url);
      if (key && !keys.includes(key)) keys.push(key);
    }

    if (storageArea && origin) {
      const idxKey = `${ORIGIN_INDEX_PREFIX}${origin}`;
      try {
        const storedIdx = await storageArea.get(idxKey);
        const mappedPolicyUrl = storedIdx?.[idxKey];
        if (mappedPolicyUrl) {
          const idxCacheKey = buildSessionCacheKey(origin, mappedPolicyUrl);
          if (idxCacheKey && !keys.includes(idxCacheKey)) {
            keys.unshift(idxCacheKey);
          }
        }
      } catch {
        // Ignore storage read errors and continue
      }
    }

    return keys;
  }

  async function lookup(origin, candidatePolicyUrls = []) {
    if (!storageArea || !origin) return null;
    const keys = await getCandidateKeys(origin, candidatePolicyUrls);
    if (keys.length === 0) return null;

    const stored = await storageArea.get(keys);
    for (const key of keys) {
      const entry = stored?.[key];
      if (!entry) continue;
      if (entry.origin !== origin) continue;
      if (!isVerifiedCacheablePayload(entry.payload, origin)) continue;
      return {
        ...entry.payload,
        fromCache: true,
        cachedAt: entry.cachedAt
      };
    }

    return null;
  }

  async function save(origin, payload) {
    if (!storageArea || !origin) return false;
    if (!isVerifiedCacheablePayload(payload, origin)) return false;

    const normPolicy = normalizePolicyUrl(payload.policyUrl);
    const cacheKey = buildSessionCacheKey(origin, normPolicy);
    if (!cacheKey) return false;

    const idxKey = `${ORIGIN_INDEX_PREFIX}${origin}`;
    const cachedAt = Date.now();
    await storageArea.set({
      [cacheKey]: {
        origin,
        policyUrl: normPolicy,
        cachedAt,
        payload: {
          analysis: payload.analysis,
          policyUrl: payload.policyUrl,
          siteContext: {
            origin,
            hostname: payload.siteContext?.hostname || '',
            title: payload.siteContext?.title || ''
          },
          discoveredLinks: payload.discoveredLinks || []
        }
      },
      [idxKey]: normPolicy
    });
    return true;
  }

  async function invalidateOrigin(origin, candidatePolicyUrls = []) {
    if (!storageArea || !origin) return;
    const keys = await getCandidateKeys(origin, candidatePolicyUrls);
    keys.push(`${ORIGIN_INDEX_PREFIX}${origin}`);
    if (keys.length > 0) {
      await storageArea.remove(keys);
    }
  }

  /**
   * Resolves a policy analysis using:
   *  1) Session cache hit (unless forceRefresh is true)
   *  2) Shared in-flight promise deduplication across simultaneous tabs
   *  3) Verified-only cache persistence
   */
  async function getOrRun({ origin, candidatePolicyUrls = [], forceRefresh = false, runFn }) {
    if (!forceRefresh) {
      const cached = await lookup(origin, candidatePolicyUrls);
      if (cached) {
        return cached;
      }
    }

    const primaryUrl = candidatePolicyUrls[0] || origin;
    const flightKey = `${origin}|${normalizePolicyUrl(primaryUrl) || primaryUrl}`;

    if (!forceRefresh && inFlight.has(flightKey)) {
      const sharedResult = await inFlight.get(flightKey);
      return { ...sharedResult };
    }

    const execution = (async () => {
      const fresh = await runFn();
      if (isVerifiedCacheablePayload(fresh, origin)) {
        await save(origin, fresh);
      }
      return {
        ...fresh,
        fromCache: false
      };
    })();

    inFlight.set(flightKey, execution);
    try {
      return await execution;
    } finally {
      if (inFlight.get(flightKey) === execution) {
        inFlight.delete(flightKey);
      }
    }
  }

  return {
    lookup,
    save,
    invalidateOrigin,
    getOrRun
  };
}
