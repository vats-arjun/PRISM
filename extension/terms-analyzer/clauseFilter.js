/**
 * clauseFilter.js
 * Extracts and scores high-signal legal clauses from Terms & Conditions
 * and Privacy Policies while stripping navigation/boilerplate noise.
 */

const CATEGORY_PATTERNS = [
  {
    category: 'Location',
    weight: 3,
    regex: /\b(geolocation|precise location|gps|exact location|location data|location information|ip[- ]based location|approximate location)\b/i
  },
  {
    category: 'Data sharing',
    weight: 4,
    regex: /\b(third[- ]part(?:y|ies)|advertising partners?|ad networks?|data brokers?|affiliates?|sell(?:ing)? (?:your )?(?:personal )?(?:data|information)|share(?:d|s)? (?:with|to)|disclose(?:d|s)? (?:to|with)|marketing partners?)\b/i
  },
  {
    category: 'Tracking',
    weight: 3,
    regex: /\b(track(?:ing|ed)?|cross[- ]site|personalized ads?|targeted advertising|behavioral advertising|cookies?|beacons?|pixels?|device fingerprint(?:ing)?|browsing activity|advertising id)\b/i
  },
  {
    category: 'Data retention',
    weight: 3,
    regex: /\b(retain(?:ed|s)?|retention|after (?:you )?(?:delete|close|terminat)|account (?:deletion|termination)|indefinitely|archive|store(?:d)? for|legitimate business purposes)\b/i
  },
  {
    category: 'Permissions',
    weight: 3,
    regex: /\b(camera|microphone|contacts?|address book|calendar|photos?|media library|clipboard|notifications?|background access|sms|call logs?)\b/i
  },
  {
    category: 'Personal info',
    weight: 2,
    regex: /\b(personal (?:data|information)|phone number|date of birth|birth ?date|home address|shipping address|billing|payment|credit card|government id|ssn|social security|biometric|email address)\b/i
  },
  {
    category: 'User rights',
    weight: 2,
    regex: /\b(opt[- ]out|delete your (?:account|data)|withdraw consent|right to (?:delete|erasure|access)|do not sell|arbitration|class action)\b/i
  }
];

const BOILERPLATE_NOISE_REGEX = /^(table of contents|back to top|last updated|effective date|copyright|all rights reserved|accept|decline|privacy policy|terms of service|terms and conditions|cookie settings)$/i;

/**
 * Normalizes whitespace and splits policy text into clean candidate sentences.
 * @param {string} rawText
 * @returns {string[]}
 */
export function splitIntoCandidateClauses(rawText) {
  if (!rawText || typeof rawText !== 'string') return [];

  const normalized = rawText
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!normalized) return [];

  const rawChunks = normalized
    .split(/(?<=[.!?])\s+|\n+/)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length >= 25 && chunk.length <= 700)
    .filter((chunk) => !BOILERPLATE_NOISE_REGEX.test(chunk));

  const seen = new Set();
  const unique = [];
  for (const chunk of rawChunks) {
    const key = chunk.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(chunk);
    }
  }
  return unique;
}

/**
 * Assesses whether extracted policy text is usable, partial, or unavailable.
 * @param {string} rawText
 * @returns {{ status: 'ok' | 'partial' | 'unavailable', wordCount: number, reason: string }}
 */
export function assessPolicyCompleteness(rawText) {
  const clean = (rawText || '').replace(/\s+/g, ' ').trim();
  if (!clean) {
    return {
      status: 'unavailable',
      wordCount: 0,
      reason: 'No Terms & Conditions or Privacy Policy text was found on this page.'
    };
  }

  const words = clean.split(' ').filter(Boolean);
  const wordCount = words.length;
  const matchedAnyCategory = CATEGORY_PATTERNS.some((entry) => entry.regex.test(clean));

  if (wordCount < 8 || (wordCount < 18 && !matchedAnyCategory)) {
    return {
      status: 'unavailable',
      wordCount,
      reason: 'The available legal text is too short or incomplete to analyze reliably.'
    };
  }

  if (wordCount < 28) {
    return {
      status: 'partial',
      wordCount,
      reason: 'Only a brief snippet was available; full policy details may be missing.'
    };
  }

  return {
    status: 'ok',
    wordCount,
    reason: ''
  };
}

/**
 * Selects the most privacy- and permission-relevant clauses from policy text.
 * @param {string} rawText
 * @param {{ maxClauses?: number }} [options]
 * @returns {{
 *   completeness: { status: 'ok' | 'partial' | 'unavailable', wordCount: number, reason: string },
 *   clauses: Array<{ text: string, categories: string[], score: number }>,
 *   condensedText: string
 * }}
 */
export function filterRelevantClauses(rawText, options = {}) {
  const maxClauses = options.maxClauses ?? 24;
  const completeness = assessPolicyCompleteness(rawText);

  if (completeness.status === 'unavailable') {
    return { completeness, clauses: [], condensedText: '' };
  }

  const candidates = splitIntoCandidateClauses(rawText);
  const scored = [];

  for (const text of candidates) {
    const categories = [];
    let score = 0;

    for (const pattern of CATEGORY_PATTERNS) {
      if (pattern.regex.test(text)) {
        categories.push(pattern.category);
        score += pattern.weight;
      }
    }

    // Boost clauses mentioning uncertainty or broad discretion ("may", "partners", "without notice")
    if (/\b(may|including without limitation|at our discretion|sole discretion|selected partners)\b/i.test(text) && score > 0) {
      score += 1;
    }

    if (score > 0) {
      scored.push({ text, categories, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const selected = scored.slice(0, maxClauses);

  return {
    completeness,
    clauses: selected,
    condensedText: selected.map((c) => c.text).join('\n')
  };
}
